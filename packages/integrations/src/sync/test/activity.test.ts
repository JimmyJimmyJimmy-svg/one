/** Google Calendar / Gmail -> crm.activity: field shape, privacy, and final skips. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { RecordRef, RecordUpsertInput, RecordUpsertResult } from "@one/contract";
import { toActivity, skipsAreFinal } from "../activity.ts";
import { runToIdle, memoryStore } from "../runner.ts";
import { newStream } from "../engine.ts";
import { createGoogleClient, videoLink } from "../../providers/google/client.ts";
import { createMock } from "../../providers/google/mock.ts";
import { CONNECTORS } from "../../connectors.ts";
import { CATALOGUE } from "../../catalogue.ts";

const ACTIVITY_KEYS = new Set(["type", "subject", "body", "occurred_at", "ends_at", "all_day", "location", "video_link", "direction", "participants", "thread_key", "status", "my_response", "my_email"]);

test("event -> meeting: organizer + attendees as participants, no description", () => {
  const r = toActivity({ kind: "event", externalId: "ev1", updatedAt: null, fields: {
    title: "Kickoff", start: "2026-11-30T14:00:00.000Z", end: "2026-11-30T14:30:00.000Z", all_day: false, location: "Room 1",
    attendees: ["Ada@Example.test", "owner@example.test"], organizer_email: "owner@example.test", status: "tentative", description: "dial-in 1234",
  } });
  assert.deepEqual(r.fields, { type: "meeting", subject: "Kickoff", occurred_at: "2026-11-30T14:00:00.000Z", ends_at: "2026-11-30T14:30:00.000Z", all_day: false, location: "Room 1", status: "tentative", participants: ["owner@example.test", "ada@example.test"] });
  assert.equal(r.externalId, "ev1", "row key stays the provider's event id");
});

test("email -> email: preview capped at 300, from + to as participants; sms untouched", () => {
  const long = "x".repeat(400);
  const r = toActivity({ kind: "message", externalId: "m1", updatedAt: null, fields: {
    channel: "email", from: "ben@example.test", to: ["owner@example.test"], subject: "Hi", snippet: long, sent_at: "2026-11-29T10:00:00.000Z", thread_external_id: "t1", direction: "inbound",
  } });
  assert.equal(String(r.fields.body).length, 300);
  assert.deepEqual({ ...r.fields, body: undefined }, { type: "email", subject: "Hi", body: undefined, occurred_at: "2026-11-29T10:00:00.000Z", direction: "inbound", thread_key: "t1", participants: ["ben@example.test", "owner@example.test"] });
  const sms = { kind: "message" as const, externalId: "s1", updatedAt: null, fields: { channel: "sms", from: "+1", to: ["+2"] } };
  assert.equal(toActivity(sms), sms);
  assert.ok(skipsAreFinal("crm.activity") && !skipsAreFinal("crm.contact"));
});

test("email without a preview (Gmail metadata response): no body, nothing made up; catalogue promises no preview", async () => {
  const r = toActivity({ kind: "message", externalId: "m2", updatedAt: null, fields: {
    channel: "email", from: "ben@example.test", to: ["owner@example.test"], subject: "Hi", sent_at: "2026-11-29T10:00:00.000Z", thread_external_id: "t2", direction: "inbound",
  } });
  assert.ok(!("body" in r.fields), "no body key when the provider gave no preview");
  const mock = createMock();
  assert.ok(mock.mail.every((m) => !("snippet" in m)), "test host follows the documented metadata response (no snippet)");
  const g = CATALOGUE.find((c) => c.id === "google")!;
  assert.ok(!/preview/i.test(g.connectHelp ?? "") && !g.bringsIn.some((b) => /preview/i.test(b)), "no preview promised");
});

test("google streams: calendar + gmail land in crm.activity, scopes and catalogue promise all three", () => {
  const g = CONNECTORS.google!;
  assert.deepEqual(g.streams.map((s) => [s.kind, s.recordRef]), [["contact", "crm.contact"], ["event", "crm.activity"], ["message", "crm.activity"]]);
  const scopes = g.oauth!.scopes ?? [];
  for (const s of ["contacts.readonly", "calendar.readonly", "gmail.metadata"]) assert.ok(scopes.some((x: string) => x.endsWith(s)), s);
  assert.ok(!scopes.some((x: string) => /gmail\.(readonly|send|modify)$/.test(x)), "metadata only");
  assert.equal(CATALOGUE.find((e) => e.id === "google")!.bringsIn.length, 3);
});

for (const kind of ["event", "message"] as const) {
  test(`runner (${kind}): CRM's "no contact" skip is final: not retried, not a failed row; matched ones link`, async () => {
    const mock = createMock();
    const client = createGoogleClient({ kind: "oauth2", accessToken: mock.accessToken }, mock.handle, { baseUrl: mock.baseUrl });
    const sent: RecordUpsertInput["rows"][] = [];
    const upsert = async (_r: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => {
      sent.push(input.rows);
      return { results: input.rows.map((r, n) => n === 0 ? { key: r.key, status: "created" as const, id: `a-${r.key}` } : { key: r.key, status: "skipped" as const, message: "No contact in One for these addresses." }) };
    };
    const store = memoryStore();
    const r = await runToIdle({ client, provider: "google", connectionId: "c", kind, recordRef: "crm.activity" as RecordRef, state: newStream(), mapping: {}, destKeys: ACTIVITY_KEYS, conflictPolicy: "keep_one", store, upsert, pageSize: 3 });
    assert.equal(r.state.status, "idle");
    assert.equal(r.state.retry?.length ?? 0, 0);
    assert.equal(r.state.failed?.length ?? 0, 0);
    const rows = sent.flat();
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.equal(row.fields.type, kind === "event" ? "meeting" : "email");
      for (const k of Object.keys(row.fields)) assert.ok(ACTIVITY_KEYS.has(k), `unexpected field ${k}`);
      assert.ok(Array.isArray(row.fields.participants) && row.fields.participants.length > 0);
    }
    assert.equal([...store.all.values()].length, sent.length, "one link per page's first (created) row");
  });
}

test("video link fills an empty location only; https only; cancelled tombstone stays cancelled without participants", () => {
  assert.equal(videoLink({ hangoutLink: "https://meet.google.com/abc-defg-hij" }), "https://meet.google.com/abc-defg-hij");
  assert.equal(videoLink({ conferenceData: { entryPoints: [{ entryPointType: "phone", uri: "tel:+1" }, { entryPointType: "video", uri: "https://zoom.us/j/1" }] } }), "https://zoom.us/j/1");
  assert.equal(videoLink({ hangoutLink: "http://meet.google.com/x" }), null);
  assert.equal(videoLink({ conferenceData: { entryPoints: [{ entryPointType: "video", uri: "javascript:alert(1)" }] } }), null);
  assert.equal(videoLink({}), null);
  const gone = toActivity({ kind: "event", externalId: "ev9", updatedAt: null, deleted: true, fields: { status: "cancelled" } });
  assert.deepEqual(gone.fields, { type: "meeting", status: "cancelled" });
  assert.equal(gone.deleted, true);
  const open = toActivity({ kind: "event", externalId: "ev8", updatedAt: null, fields: { title: "Solo", status: "confirmed" } });
  assert.deepEqual(open.fields.participants, [], "a live event with nobody still says so");
});

test("my_response: the connecting member's own answer passes through; unknown to CRM until it declares the field", () => {
  const r = toActivity({ kind: "event", externalId: "ev7", updatedAt: null, fields: { title: "Pitch", status: "confirmed", my_response: "declined" } });
  assert.equal(r.fields.my_response, "declined");
});

test("my_email: the connected account's address passes through on meetings and emails", () => {
  const ev = toActivity({ kind: "event", externalId: "ev10", updatedAt: null, fields: { title: "Pitch", status: "confirmed", my_email: "owner@example.test" } });
  assert.equal(ev.fields.my_email, "owner@example.test");
  const em = toActivity({ kind: "message", externalId: "m10", updatedAt: null, fields: { channel: "email", subject: "Hi", from: "a@x.test", to: [], my_email: "owner@example.test" } });
  assert.equal(em.fields.my_email, "owner@example.test");
  const none = toActivity({ kind: "message", externalId: "m11", updatedAt: null, fields: { channel: "email", subject: "Hi", from: "a@x.test", to: [] } });
  assert.equal("my_email" in none.fields, false, "not sent when unknown, so CRM keeps what it has");
});
