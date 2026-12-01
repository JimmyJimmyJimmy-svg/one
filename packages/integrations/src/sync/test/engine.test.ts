import { test } from "node:test";
import assert from "node:assert/strict";
import { newStream, startRun, afterPage, afterError, isDue, sinceFor, resetToBackfill, backoffSeconds, planUpserts, absorbResults, mergeFields, valuesHash, moduleMergedFields, missingImportOptions, MAX_ATTEMPTS, type RecordLink } from "../engine.ts";
import type { NeutralRecord } from "../../providers/types.ts";

const rec = (id: string, updatedAt: string | null, fields: NeutralRecord["fields"], extra: Partial<NeutralRecord> = {}): NeutralRecord => ({ kind: "contact", externalId: id, updatedAt, fields, ...extra });
const T0 = new Date("2026-11-28T12:00:00Z");

test("backfill then incremental: watermark commits only at the end, never past run start", () => {
  let s = startRun(newStream(), T0);
  assert.equal(s.status, "running");
  assert.equal(sinceFor(s.watermark), null); // backfill
  s = afterPage(s, { records: [rec("a", "2026-11-01T00:00:00Z", {})], nextCursor: "p2" }, { created: 1 }, T0);
  assert.equal(s.watermark, null, "not committed mid-run");
  assert.equal(s.cursor, "p2");
  // a record edited during the run has updatedAt after run start: the watermark must not pass the start
  s = afterPage(s, { records: [rec("b", "2026-11-28T12:30:00Z", {})], nextCursor: null }, { created: 1 }, new Date("2026-11-28T12:40:00Z"));
  assert.equal(s.status, "idle");
  assert.equal(s.watermark, "2026-11-28T12:00:00.000Z");
  assert.deepEqual([s.counts.created, s.cursor], [2, null]);
  assert.equal(sinceFor(s.watermark), "2026-11-28T11:55:00.000Z", "5 min overlap");
});

test("incremental with older max updatedAt uses it; provider sync token wins and passes through", () => {
  let s = startRun({ ...newStream(), watermark: "2026-11-27T00:00:00.000Z", lastSuccessAt: "x" }, T0);
  s = afterPage(s, { records: [rec("a", "2026-11-28T09:00:00Z", {})], nextCursor: null }, {}, T0);
  assert.equal(s.watermark, "2026-11-28T09:00:00Z");
  let g = startRun(newStream(), T0);
  g = afterPage(g, { records: [], nextCursor: "n", watermark: null }, {}, T0);
  g = afterPage(g, { records: [rec("e", "2026-11-28T13:00:00Z", {})], nextCursor: null, watermark: "SYNC_TOKEN_1" }, {}, T0);
  assert.equal(g.watermark, "SYNC_TOKEN_1");
  assert.equal(sinceFor(g.watermark), "SYNC_TOKEN_1");
  assert.equal(resetToBackfill(g).watermark, null);
});

test("errors: auth stops at once; rate limit honours Retry-After and keeps the cursor; cap -> needs attention", () => {
  let s = afterPage(startRun(newStream(), T0), { records: [], nextCursor: "p2" }, {}, T0);
  const auth = afterError(s, { code: "auth", message: "Reconnect", retryAfterSeconds: null }, T0);
  assert.equal(auth.status, "needs_attention");
  assert.equal(isDue(auth, new Date(T0.getTime() + 864e5)), false);
  const rl = afterError(s, { code: "rate_limited", message: "slow", retryAfterSeconds: 600 }, T0, () => 0.5);
  assert.deepEqual([rl.status, rl.cursor, rl.nextRunAt], ["backoff", "p2", "2026-11-28T12:10:00.000Z"]);
  assert.equal(isDue(rl, new Date("2026-11-28T12:09:59Z")), false);
  assert.equal(isDue(rl, new Date("2026-11-28T12:10:00Z")), true);
  assert.equal(startRun(rl, T0).cursor, "p2", "resume keeps cursor");
  for (let i = 0; i < MAX_ATTEMPTS; i++) s = afterError(s, { code: "unavailable", message: "down", retryAfterSeconds: null }, T0, () => 0.5);
  assert.equal(s.status, "needs_attention");
  assert.equal(backoffSeconds(1, null, () => 0), 24);
  assert.equal(backoffSeconds(9, null, () => 1), 8640);
});

test("isDue: never-run, interval, paused", () => {
  assert.equal(isDue(newStream(), T0), true);
  const done = { ...newStream(), lastSuccessAt: "2026-11-28T11:30:00Z" };
  assert.equal(isDue(done, T0, 60), false);
  assert.equal(isDue(done, T0, 15), true);
  assert.equal(isDue({ ...done, status: "paused" }, T0, 1), false);
});

test("planUpserts: unchanged skipped by hash, previous passed for three-way merge, duplicates and unseen deletes dropped", () => {
  const dest = new Set(["email", "first_name", "company"]);
  const mapping = { company_name: "company", title: null };
  const r1 = rec("1", null, { email: "a@x.test", first_name: "Ann", company_name: "Acme", title: "CEO" });
  const linkFields = { email: "a@x.test", first_name: "Ann", company: "Acme" };
  const links = new Map<string, RecordLink>([["1", { recordId: "c1", lastValues: linkFields, valuesHash: valuesHash(linkFields, { lines: null, deleted: false }) }], ["2", { recordId: "c2", lastValues: { email: "b@x.test" }, valuesHash: "old" }]]);
  const plan = planUpserts([r1, rec("2", null, { email: "b@x.test", first_name: "Bo" }), rec("2", null, { email: "dup" }), rec("3", null, { email: "c@x.test" }), rec("4", null, {}, { deleted: true })], links, mapping, dest);
  assert.deepEqual(plan.unchanged, ["1", "4"]);
  assert.deepEqual(plan.rows, [
    { key: "2", id: "c2", fields: { email: "b@x.test", first_name: "Bo" }, previous: { email: "b@x.test" } },
    { key: "3", id: null, fields: { email: "c@x.test" } },
  ]);
  const abs = absorbResults(plan, { results: [{ key: "2", status: "conflict", id: "c2", conflicts: [{ field: "first_name", one: "Bob", incoming: "Bo" }] }, { key: "3", status: "created", id: "c3" }] });
  assert.deepEqual(abs.counts, { created: 1, updated: 1, unchanged: 2, archived: 0, conflicts: 1, errors: 0 });
  assert.equal(abs.links.length, 2);
  // "conflict" = the app kept every value -> not a write (disconnect's "changed since" check keeps the old time)
  assert.deepEqual(abs.links.map((l) => l.wrote), [false, true]);
  assert.deepEqual(abs.conflicts[0], { externalId: "2", recordId: "c2", field: "first_name", one: "Bob", incoming: "Bo" });
  // re-running the same page after links are stored is a no-op
  const links2 = new Map(abs.links.map((l) => [l.externalId, { recordId: l.recordId, lastValues: l.lastValues, valuesHash: l.valuesHash }]));
  assert.equal(planUpserts([rec("2", null, { email: "b@x.test", first_name: "Bo" }), rec("3", null, { email: "c@x.test" })], links2, mapping, dest).rows.length, 0);
});

test("mergeFields: three-way rule", () => {
  const base = { name: "Acme", phone: "1", city: "Paris", tags: [] as string[] };
  const one = { name: "Acme Inc", phone: "1", city: "Paris", tags: ["vip"] };
  const inc = { name: "ACME", phone: "2", city: "Paris", tags: ["x"] };
  const r = mergeFields(base, one, inc);
  assert.deepEqual(r.patch, { phone: "2", tags: ["vip", "x"] }, "lists merge as set changes");
  assert.deepEqual(r.conflicts.map((c) => c.field), ["name"]);
  assert.deepEqual(mergeFields(base, one, inc, "take_incoming").patch, { name: "ACME", phone: "2", tags: ["vip", "x"] });
  // list: removed at source since base -> removed in One; One's own additions kept
  assert.deepEqual(mergeFields({ t: ["a", "b"] }, { t: ["a", "b", "mine"] }, { t: ["b"] }).patch, { t: ["b", "mine"] });
  assert.deepEqual(mergeFields(undefined, { t: ["a"] }, { t: ["b"] }).patch, { t: ["a", "b"] }, "first import = union");
  // module-merged fields are left to the module
  assert.deepEqual(mergeFields({ consent: "subscribed" }, { consent: "unsubscribed" }, { consent: "subscribed2" }, "take_incoming", new Set(["consent"])), { patch: {}, conflicts: [] });
  // first import: fill empties, conflict on differing non-empty
  const first = mergeFields(undefined, { name: "Acme Inc", phone: null }, { name: "ACME", phone: "2" });
  assert.deepEqual([first.patch, first.conflicts.map((c) => c.field)], [{ phone: "2" }, ["name"]]);
  // source unchanged, One edited: keep One silently
  assert.deepEqual(mergeFields({ a: "x" }, { a: "y" }, { a: "x" }), { patch: {}, conflicts: [] });
});

/* ── runner robustness (independent checker findings 4, 5, 7) ── */
import { runStep, runToIdle, memoryStore } from "../runner.ts";
import { RETRY_LIMIT } from "../engine.ts";
import { ProviderError, type ProviderClient } from "../../providers/types.ts";
import type { RecordRef, RecordUpsertInput, RecordUpsertResult } from "@one/contract";

const ALLK = new (class extends Set<string> { override has() { return true; } })();
const pagesClient = (pages: NeutralRecord[][], opts: { sameCursor?: boolean; resync?: boolean } = {}): ProviderClient => ({
  provider: "t", name: "Test", kinds: ["contact"],
  async testConnection() { return { account: "t", sandbox: true }; },
  async fetchPage({ cursor }) {
    if (opts.resync) throw Object.assign(new ProviderError("invalid", "Re-reading everything."), { resync: true });
    const i = cursor ? Number(cursor) : 0;
    return { records: pages[i] ?? [], nextCursor: opts.sameCursor ? "0" : i + 1 < pages.length ? String(i + 1) : null };
  },
});
const base = (client: ProviderClient, upsert: (ref: RecordRef, input: RecordUpsertInput) => Promise<RecordUpsertResult>, store = memoryStore()) =>
  ({ client, provider: "t", connectionId: "c", kind: "contact" as const, recordRef: "crm.contact" as RecordRef, state: newStream(), mapping: {}, destKeys: ALLK, conflictPolicy: "keep_one" as const, store, upsert });

test("atomic: a failure after the module write rolls both back, so the retry does not create a duplicate", async () => {
  const db: string[] = [];
  const store = memoryStore();
  let failLinks = true;
  const origSave = store.saveLinks.bind(store);
  store.saveLinks = async (...a) => { if (failLinks) { failLinks = false; throw new Error("db blip"); } return origSave(...a); };
  const upsert = async (_r: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => ({ results: input.rows.map((r) => (r.id ? { key: r.key, status: "unchanged" as const, id: r.id } : (db.push(r.key), { key: r.key, status: "created" as const, id: `id-${db.length}` }))) });
  // atomic = snapshot/restore of the fake module table (what a real transaction rollback does)
  const atomic = async <T,>(fn: () => Promise<T>) => { const snap = db.length; try { return await fn(); } catch (e) { db.length = snap; throw e; } };
  const client = pagesClient([[rec("x1", null, { email: "a@x.test" })]]);
  const first = await runStep({ ...base(client, upsert, store), atomic });
  assert.equal(first.state.status, "backoff");
  assert.equal(db.length, 0, "module write rolled back with the failed link write");
  const second = await runToIdle({ ...base(client, upsert, store), state: first.state, atomic, now: () => new Date(Date.now() + 864e5) });
  assert.equal(second.state.status, "idle");
  assert.deepEqual(db, ["x1"], "exactly one record created");
});

test("refused rows are retried on later runs past the watermark, then listed as failed after the limit", async () => {
  let refuse = true;
  const seen: string[] = [];
  const upsert = async (_r: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => ({
    results: input.rows.map((r) => { seen.push(r.key); return r.key === "bad" && refuse ? { key: r.key, status: "error" as const, message: "Missing company." } : { key: r.key, status: "created" as const, id: `id-${r.key}` }; }),
  });
  const store = memoryStore();
  const client = pagesClient([[rec("ok", null, { email: "o@x.test" }), rec("bad", null, { email: "b@x.test" })]]);
  let r = await runToIdle(base(client, upsert, store));
  assert.equal(r.state.status, "idle");
  assert.deepEqual(r.state.retry?.map((x) => x.row.key), ["bad"]);
  // Next run: the provider no longer returns "bad" (watermark moved past it), but it is re-sent and now succeeds.
  refuse = false;
  const empty = pagesClient([[]]);
  r = await runToIdle({ ...base(empty, upsert, store), state: r.state });
  assert.deepEqual(r.state.retry, []);
  assert.ok(store.all.has("contact:bad"), "linked after retry");
  // A row that keeps failing is given up after RETRY_LIMIT runs and listed.
  refuse = true;
  let s = (await runToIdle(base(pagesClient([[rec("bad2", null, { email: "z" })]]), async (_r, input) => ({ results: input.rows.map((x) => ({ key: x.key, status: "skipped" as const, message: "No match." })) }), memoryStore()))).state;
  for (let k = 0; k < RETRY_LIMIT; k++) s = (await runToIdle({ ...base(empty, async (_r, input) => ({ results: input.rows.map((x) => ({ key: x.key, status: "skipped" as const, message: "No match." })) })), state: s })).state;
  assert.deepEqual([s.retry?.length, s.failed?.map((f) => f.key)], [0, ["bad2"]]);
});

test("check B5 n24: a waiting row the overlap window returns again is counted once and keeps its try count", async () => {
  const no = async (_r: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => ({ results: input.rows.map((x) => ({ key: x.key, status: "error" as const, message: "Add an exchange rate." })) });
  const store = memoryStore();
  let r = await runToIdle(base(pagesClient([[rec("a", null, { e: "1" }), rec("last", null, { e: "2" })]]), no, store));
  assert.equal(r.state.counts.errors, 2);
  for (let k = 0; k < 2; k++) {
    // Incremental run: retry pass re-sends a + last, then the page (overlap) holds "last" again.
    r = await runToIdle({ ...base(pagesClient([[rec("last", null, { e: "2" })]]), no, store), state: r.state });
    assert.equal(r.state.counts.errors, 2, "two waiting rows, not three problems");
    assert.deepEqual(r.state.retry?.map((x) => [x.row.key, x.attempts]).sort(), [["a", k + 1], ["last", k + 1]]);
  }
});

test("check B5 n24 (checker): the overlap row on a later page, a row saved later in the run, a given-up row", async () => {
  const no = async (_r: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => ({ results: input.rows.map((x) => ({ key: x.key, status: "error" as const, message: "Add an exchange rate." })) });
  const store = memoryStore();
  let r = await runToIdle(base(pagesClient([[rec("a", null, { e: "1" }), rec("last", null, { e: "2" })]]), no, store));
  // Overlap row on page 2 of an incremental run: still one problem per row, try count kept.
  r = await runToIdle({ ...base(pagesClient([[rec("other", null, { e: "3" })], [rec("last", null, { e: "2" })]]), no, store), state: r.state });
  assert.equal(r.state.counts.errors, 3, "a, last, other: one each");
  assert.equal(r.state.retry?.find((x) => x.row.key === "last")?.attempts, 1);
  assert.equal(r.state.runRetried, undefined, "cleared at the end of the run");
  // Refused in the retry pass, then saved on a later page of the same run: no problem left.
  let ok = false;
  const later = async (_r: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => ({ results: input.rows.map((x) => ok ? { key: x.key, status: "created" as const, id: `id-${x.key}` } : { key: x.key, status: "error" as const, message: "No." }) });
  const flip: ProviderClient = { ...pagesClient([[], [rec("a", null, { e: "1" })]]), async fetchPage(q) { const p = await pagesClient([[], [rec("a", null, { e: "1" })]]).fetchPage(q); if (q.cursor) ok = true; return p; } };
  const s2 = (await runToIdle({ ...base(flip, later, memoryStore()), state: { ...newStream(), retry: [{ row: { key: "a", fields: { e: "1" } }, attempts: 1, message: "No." }] } })).state;
  assert.deepEqual([s2.counts.errors, s2.counts.created, s2.retry?.length], [0, 1, 0]);
  // Given up in the retry pass, refused again on a later page: stays failed, not waiting again.
  const s3 = (await runToIdle({ ...base(pagesClient([[], [rec("g", null, { e: "1" })]]), no, memoryStore()), state: { ...newStream(), retry: [{ row: { key: "g", fields: { e: "1" } }, attempts: RETRY_LIMIT - 1, message: "No." }] } })).state;
  assert.deepEqual([s3.retry?.length, s3.failed?.map((f) => f.key), s3.counts.errors], [0, ["g"], 1]);
});

test("loop guards: same cursor twice stops with backoff; resync during a backfill backs off instead of spinning", async () => {
  const up = async (_r: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => ({ results: input.rows.map((x) => ({ key: x.key, status: "created" as const, id: x.key })) });
  const loop = await runToIdle(base(pagesClient([[rec("a", null, { e: "1" })], [rec("b", null, { e: "2" })]], { sameCursor: true }), up), 50);
  assert.equal(loop.state.status, "backoff");
  assert.match(loop.state.lastError?.message ?? "", /same page twice/);
  assert.ok(loop.steps < 5);
  const rs = await runToIdle(base(pagesClient([], { resync: true }), up), 50);
  assert.equal(rs.state.status, "backoff");
  assert.ok(rs.steps <= 2);
  const fromIncr = await runStep({ ...base(pagesClient([], { resync: true }), up), state: { ...newStream(), watermark: "TOKEN" } });
  assert.deepEqual([fromIncr.state.watermark, fromIncr.done], [null, false], "expired token -> one backfill restart");
});

test("1.3.1: module-merged fields (consent) never reach the review queue; required batch options are reported", () => {
  const fields = [{ key: "email", merge: undefined }, { key: "consent", merge: "module" as const }, { key: "tags", merge: "three_way" as const }];
  const mf = moduleMergedFields(fields);
  assert.deepEqual([...mf], ["consent"]);
  const plan = { rows: [{ key: "1", id: "m1", fields: { email: "a@x.test", consent: "subscribed" } }], unchanged: [] };
  const abs = absorbResults(plan, { results: [{ key: "1", status: "conflict", id: "m1", conflicts: [{ field: "consent", one: "unsubscribed", incoming: "subscribed" }, { field: "name", one: "A", incoming: "B" }] }] }, mf);
  assert.deepEqual(abs.conflicts.map((c) => c.field), ["name"], "consent conflict dropped, ordinary conflict kept");
  assert.equal(abs.counts.conflicts, 1);
  const type = { importOptions: [{ key: "consent_choice", label: "Email permission", type: "select", required: true }, { key: "add_tags", label: "Tags", type: "list" }] };
  assert.deepEqual(missingImportOptions(type, undefined), ["Email permission"]);
  assert.deepEqual(missingImportOptions(type, { consent_choice: "" }), ["Email permission"]);
  assert.deepEqual(missingImportOptions(type, { consent_choice: "none" }), []);
  assert.deepEqual(missingImportOptions({ fields: [] }, undefined), [], "types without importOptions (pre-1.3.2 types()) never block");
});

test("planUpserts: a document void at the source and never imported is not sent; a linked one still goes (s35)", () => {
  const dest = new Set(["number", "status"]);
  const links = new Map<string, RecordLink>([["9", { recordId: "d9", lastValues: { number: "9", status: "open" }, valuesHash: "old" }]]);
  const plan = planUpserts([rec("8", null, { number: "8", status: "void" }), rec("9", null, { number: "9", status: "void" }), rec("7", null, { number: "7", status: "open" })], links, {}, dest);
  assert.deepEqual(plan.unchanged, ["8"]);
  assert.deepEqual(plan.rows.map((r) => [r.key, r.id]), [["9", "d9"], ["7", null]]);
});

test("absorbResults keeps the app's message on updated rows as notes (erp n3 starting-account renames)", () => {
  const plan = { rows: [{ key: "a1", id: null, fields: { name: "Cash on Hand" } }, { key: "a2", id: null, fields: { name: "Sales" } }], unchanged: [] };
  const res = { results: [
    { key: "a1", status: "updated" as const, id: "11111111-1111-4111-8111-111111111111", message: "One's starting account \"Bank account\" (1000) is now \"Cash on Hand\", the Xero name" },
    { key: "a2", status: "updated" as const, id: "22222222-2222-4222-8222-222222222222" },
  ] };
  const abs = absorbResults(plan as never, res as never);
  assert.deepEqual(abs.notes, ["One's starting account \"Bank account\" (1000) is now \"Cash on Hand\", the Xero name"]);
  assert.equal(abs.counts.updated, 2);
});
