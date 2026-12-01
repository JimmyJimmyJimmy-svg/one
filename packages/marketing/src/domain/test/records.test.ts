import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeContact, optOutOf, sameTags, type ContactNow } from "../records.ts";

const now = (o: Partial<ContactNow> = {}): ContactNow => ({ name: "Ana", tags: ["vip"], consent: "pending", ...o });

test("new contact takes incoming name + tags + extra tags", () => {
  const p = mergeContact({ now: null, incoming: { name: "Ana", tags: ["a"] }, extraTags: ["list"] });
  assert.equal(p.name, "Ana");
  assert.deepEqual(p.tags, ["a", "list"]);
  assert.equal(p.optOut, null);
});

test("name three-way: provider change taken when One unchanged; both changed = conflict; take_incoming overwrites", () => {
  assert.equal(mergeContact({ now: now(), incoming: { name: "Ana B" }, previous: { name: "Ana" } }).name, "Ana B");
  const c = mergeContact({ now: now({ name: "Ana One" }), incoming: { name: "Ana B" }, previous: { name: "Ana" } });
  assert.equal(c.name, "Ana One");
  assert.deepEqual(c.conflicts, [{ field: "name", one: "Ana One", incoming: "Ana B" }]);
  assert.equal(mergeContact({ now: now({ name: "Ana One" }), incoming: { name: "Ana B" }, previous: { name: "Ana" }, policy: "take_incoming" }).name, "Ana B");
  // provider unchanged since last time: One's edit stands, no conflict
  const u = mergeContact({ now: now({ name: "Ana One" }), incoming: { name: "Ana" }, previous: { name: "Ana" } });
  assert.equal(u.name, "Ana One"); assert.equal(u.conflicts.length, 0);
});

test("name first import: fills empty, empty incoming changes nothing, different = conflict", () => {
  assert.equal(mergeContact({ now: now({ name: null }), incoming: { name: "X" } }).name, "X");
  const e = mergeContact({ now: now(), incoming: { name: null } });
  assert.equal(e.name, "Ana"); assert.equal(e.conflicts.length, 0);
  assert.equal(mergeContact({ now: now(), incoming: { name: "Other" } }).conflicts.length, 1);
  assert.equal(mergeContact({ now: now(), incoming: {} }).name, "Ana");
});

test("tags merge as set changes, never conflict", () => {
  // previous [vip, a], incoming [vip, b], One has [vip, a, mine] -> remove a, add b, keep mine
  const p = mergeContact({ now: now({ tags: ["vip", "a", "mine"] }), incoming: { tags: ["vip", "b"] }, previous: { tags: ["vip", "a"] } });
  assert.ok(sameTags(p.tags, ["vip", "mine", "b"]));
  assert.equal(p.conflicts.length, 0);
  // no previous -> union
  assert.ok(sameTags(mergeContact({ now: now(), incoming: { tags: ["x"] } }).tags, ["vip", "x"]));
  // incoming without tags key -> unchanged
  assert.deepEqual(mergeContact({ now: now(), incoming: {} }).tags, ["vip"]);
  // cap 20
  assert.equal(mergeContact({ now: null, incoming: { tags: Array.from({ length: 30 }, (_, i) => `t${i}`) } }).tags.length, 20);
});

test("consent: only opt-outs travel in; subscribed ignored; not re-applied; never over an opt-out", () => {
  assert.equal(mergeContact({ now: now(), incoming: { consent: "subscribed" } }).optOut, null);
  assert.equal(mergeContact({ now: now({ consent: "subscribed" }), incoming: { consent: "unsubscribed" } }).optOut, "unsubscribe");
  assert.equal(mergeContact({ now: null, incoming: { consent: "Cleaned" } }).optOut, "hard_bounce");
  assert.equal(mergeContact({ now: now({ consent: "subscribed" }), incoming: { consent: "Marked as spam" } }).optOut, "complaint");
  // the caller already sent this opt-out; the person signed up again in One since: stays subscribed
  assert.equal(mergeContact({ now: now({ consent: "subscribed" }), incoming: { consent: "unsubscribed" }, previous: { consent: "unsubscribed" }, sameRecord: true }).optOut, null);
  // previous was subscribed, now unsubscribed -> applies
  assert.equal(mergeContact({ now: now({ consent: "subscribed" }), incoming: { consent: "unsubscribed" }, previous: { consent: "subscribed" } }).optOut, "unsubscribe");
  // already opted out in any way: nothing to apply
  assert.equal(mergeContact({ now: now({ consent: "complained" }), incoming: { consent: "unsubscribed" } }).optOut, null);
  assert.equal(optOutOf("subscribed"), null);
  assert.equal(optOutOf(null), null);
});

test("checker H1/M5: list choice applies only without a status or with 'subscribed'; opt-out re-sent to a new record applies", () => {
  assert.equal(mergeContact({ now: null, incoming: {} }).listChoiceApplies, true);
  assert.equal(mergeContact({ now: null, incoming: { consent: "Subscribed" } }).listChoiceApplies, true);
  for (const v of ["pending", "transactional", "archived", "unsubscribed"]) assert.equal(mergeContact({ now: null, incoming: { consent: v } }).listChoiceApplies, false, v);
  // already sent before, same record: not re-applied, and still no permission from the list
  const same = mergeContact({ now: now(), incoming: { consent: "unsubscribed" }, previous: { consent: "unsubscribed" }, sameRecord: true });
  assert.equal(same.optOut, null); assert.equal(same.listChoiceApplies, false);
  // changed address -> new record: the opt-out applies
  assert.equal(mergeContact({ now: null, incoming: { consent: "unsubscribed" }, previous: { consent: "unsubscribed" } }).optOut, "unsubscribe");
  // matched a different record than the caller linked: applies
  assert.equal(mergeContact({ now: now(), incoming: { consent: "unsubscribed" }, previous: { consent: "unsubscribed" }, sameRecord: false }).optOut, "unsubscribe");
});
