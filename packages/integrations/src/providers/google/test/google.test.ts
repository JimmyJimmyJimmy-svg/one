import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderError, type NeutralKind, type NeutralRecord, type ProviderClient } from "../../types.ts";
import { createGoogleClient, GMAIL_BACKFILL_DAYS, GoogleResyncRequiredError, isResyncRequired, parseAddresses } from "../client.ts";
import { createMock } from "../mock.ts";

async function drain(client: ProviderClient, kind: NeutralKind, since: string | null, pageSize = 2) {
  const records: NeutralRecord[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let watermark: string | null | undefined;
  do {
    const page = await client.fetchPage({ kind, cursor, since, pageSize });
    records.push(...page.records);
    cursor = page.nextCursor;
    watermark = page.watermark;
    pages++;
    assert.ok(pages < 100);
  } while (cursor);
  return { records, pages, watermark };
}

function setup() {
  const mock = createMock();
  const client = createGoogleClient({ kind: "oauth2", accessToken: mock.accessToken }, mock.handle, { baseUrl: mock.baseUrl });
  return { mock, client };
}

async function caught(p: Promise<unknown>): Promise<ProviderError> {
  try { await p; } catch (e) { assert.ok(e instanceof ProviderError); return e; }
  assert.fail("expected an error");
}

test("testConnection returns the signed-in email", async () => {
  const { mock, client } = setup();
  assert.deepEqual(await client.testConnection(), { account: "owner@example.test", sandbox: false });
  assert.deepEqual(mock.seen[0], { scheme: "Bearer", authOk: true });
});

test("contacts: backfill over >=3 pages equals the seed, mapped fields, sync-token watermark", async () => {
  const { mock, client } = setup();
  const { records, pages, watermark } = await drain(client, "contact", null, 2);
  assert.ok(pages >= 3);
  assert.deepEqual(records.map((r) => r.externalId).sort(), mock.people.map((p) => String(p.resourceName)).sort());
  assert.match(String(watermark), /^people-sync:/);
  const ada = records.find((r) => r.fields.first_name === "Ada")!;
  assert.deepEqual(ada.fields, {
    first_name: "Ada", last_name: "Example", full_name: "Ada Example",
    email: "ada@example.test", emails: ["ada@example.test", "ada.home@example.test"],
    phone: "+14165550100", phones: ["+14165550100", "416-555-0101"],
    company_name: "Example Works", title: "Director", notes: "Met at the synthetic trade show",
  });
  assert.match(String(ada.updatedAt), /Z$/);
  const first = mock.calls.find((c) => c.path === "/v1/people/me/connections")!;
  assert.equal(first.query.requestSyncToken, "true");
  assert.ok(first.query.personFields!.includes("names"));
  const second = mock.calls.filter((c) => c.path === "/v1/people/me/connections")[1]!;
  assert.ok(second.query.pageToken);
  assert.equal(second.query.personFields, first.query.personFields, "page requests repeat the original params");
});

test("contacts: incremental with the sync token returns only changes, deletions flagged", async () => {
  const { mock, client } = setup();
  const { watermark } = await drain(client, "contact", null, 3);
  const ben = String(mock.people[1]!.resourceName);
  const cleo = String(mock.people[2]!.resourceName);
  mock.updateContact(ben, { biographies: [{ value: "Updated note" }] });
  mock.deleteContact(cleo);
  const added = mock.addContact({ given: "Hal", family: "New", email: "hal@example.test" });
  const inc = await drain(client, "contact", watermark!, 2);
  const byId = new Map(inc.records.map((r) => [r.externalId, r]));
  assert.deepEqual([...byId.keys()].sort(), [ben, cleo, String(added.resourceName)].sort());
  assert.equal(byId.get(cleo)!.deleted, true);
  assert.equal(byId.get(ben)!.fields.notes, "Updated note");
  assert.notEqual(inc.watermark, watermark);
  const syncCalls = mock.calls.filter((c) => c.query.syncToken);
  assert.ok(syncCalls.length >= 2, "syncToken is repeated on every page of a sync");
  assert.ok(syncCalls.every((c) => c.query.syncToken === watermark!.slice("people-sync:".length)));
  // ISO since (no token yet): client-side filter by source updateTime
  const iso = new Date(Date.now() - 60_000).toISOString();
  const viaIso = await drain(client, "contact", iso, 3);
  assert.deepEqual(viaIso.records.map((r) => r.externalId).sort(), [ben, String(added.resourceName)].sort());
});

test("contacts: expired sync token -> resync-required error (code invalid, resync true)", async () => {
  const { mock, client } = setup();
  const { watermark } = await drain(client, "contact", null, 10);
  mock.expireSyncTokens();
  const e = await caught(client.fetchPage({ kind: "contact", cursor: null, since: watermark!, pageSize: 10 }));
  assert.ok(e instanceof GoogleResyncRequiredError);
  assert.ok(isResyncRequired(e));
  assert.equal(e.code, "invalid");
  assert.equal(e.resync, true);
  assert.match(e.message, /full re-sync/);
  const again = await drain(client, "contact", null, 10);
  assert.equal(again.records.length, mock.people.length);
  assert.equal((await drain(client, "contact", again.watermark!, 10)).records.length, 0);
});

test("calendar: backfill, UTC conversion, all-day, sync token incremental with cancellations, 410 resync", async () => {
  const { mock, client } = setup();
  const { records, pages, watermark } = await drain(client, "event", null, 2);
  assert.ok(pages >= 3);
  assert.deepEqual(records.map((r) => r.externalId).sort(), mock.events.map((e) => String(e.id)).sort());
  assert.match(String(watermark), /^calendar-sync:/);
  const m1 = records.find((r) => r.fields.title === "Synthetic meeting 1")!;
  const seedStart = String((mock.events[1]!.start as { dateTime: string }).dateTime);
  assert.equal(m1.fields.start, new Date(seedStart).toISOString());
  assert.match(String(m1.fields.start), /T14:00:00\.000Z$/);
  assert.deepEqual(m1.fields.attendees, ["owner@example.test", "guest1@example.test"]);
  assert.equal(m1.fields.all_day, false);
  assert.equal(m1.fields.location, "Room 1");
  assert.equal(m1.fields.organizer_email, "owner@example.test");
  assert.equal(m1.fields.my_email, "owner@example.test", "organizer marked self when the account is not an attendee with self");
  const allDay = records.find((r) => r.fields.all_day === true)!;
  assert.match(String(allDay.fields.start), /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(mock.calls.filter((c) => c.path.endsWith("/events")).every((c) => c.query.singleEvents === "true"));

  const target = String(mock.events[0]!.id);
  mock.cancelEvent(target);
  mock.updateEvent(String(mock.events[2]!.id), { summary: "Renamed" });
  const inc = await drain(client, "event", watermark!, 1);
  assert.deepEqual(inc.records.map((r) => r.externalId).sort(), [target, String(mock.events[2]!.id)].sort());
  assert.equal(inc.records.find((r) => r.externalId === target)!.deleted, true);
  assert.ok(mock.calls.some((c) => c.query.syncToken && c.query.pageToken), "pages of a sync repeat the syncToken");

  // ISO since -> updatedMin + showDeleted
  const iso = new Date(Date.now() - 60_000).toISOString();
  const viaIso = await drain(client, "event", iso, 5);
  assert.equal(viaIso.records.length, 2);
  const umCall = mock.calls.find((c) => c.query.updatedMin)!;
  assert.equal(umCall.query.showDeleted, "true");
  assert.equal(umCall.query.syncToken, undefined);

  mock.expireSyncTokens();
  const e = await caught(client.fetchPage({ kind: "event", cursor: null, since: inc.watermark!, pageSize: 5 }));
  assert.equal(e.status, 410);
  assert.ok(isResyncRequired(e));
});

test("gmail: list + metadata get, header parsing, after: incremental", async () => {
  const { mock, client } = setup();
  const { records, pages } = await drain(client, "message", null, 2);
  assert.ok(pages >= 3);
  assert.deepEqual(records.map((r) => r.externalId).sort(), mock.mail.map((m) => String(m.id)).sort());
  const get = mock.calls.find((c) => /\/messages\/[^/]+$/.test(c.path))!;
  assert.equal(get.query.format, "metadata");
  assert.equal(get.query.metadataHeaders, "From,To,Subject,Date");
  const sent = records.find((r) => r.fields.direction === "outbound")!;
  const seed = mock.mail.find((m) => m.id === sent.externalId)!;
  assert.deepEqual(sent.fields, {
    channel: "email", from: "owner@example.test", to: [`guest${String(sent.fields.subject).slice(-1)}@example.test`, "j.doe@example.test"],
    subject: String(sent.fields.subject),
    sent_at: new Date(Number(seed.internalDate)).toISOString(), thread_external_id: String(seed.threadId), direction: "outbound",
    my_email: "owner@example.test",
  });
  assert.equal(mock.calls.filter((c) => c.path === "/gmail/v1/users/me/profile").length, 1, "mailbox address read once per client");
  const inbound = records.find((r) => r.fields.direction === "inbound")!;
  assert.match(String(inbound.fields.from), /^ben\d@example\.test$/);

  const since = new Date(Date.now() - 1000).toISOString();
  const fresh = mock.addMail({ from: "x@example.test", to: "owner@example.test", subject: "New", at: new Date() });
  const inc = await drain(client, "message", since, 5);
  assert.deepEqual(inc.records.map((r) => r.externalId), [String(fresh.id)]);
  assert.ok(mock.calls.filter((c) => c.path === "/gmail/v1/users/me/messages").every((c) => c.query.q === undefined), "no q under gmail.metadata");
  assert.equal(inc.pages, 1, "stops at the first older message");
});

test("gmail: first run stops at the backfill floor and leaves drafts out", async () => {
  const { mock, client } = setup();
  const old = mock.addMail({ from: "x@example.test", to: "owner@example.test", subject: "Old", at: new Date(Date.now() - (GMAIL_BACKFILL_DAYS + 5) * 86400_000) });
  const draft = mock.addMail({ from: "owner@example.test", to: "ada@example.test", subject: "Draft", at: new Date(), labels: ["DRAFT"] });
  const { records } = await drain(client, "message", null, 3);
  const ids = records.map((r) => r.externalId);
  assert.ok(!ids.includes(String(old.id)) && !ids.includes(String(draft.id)));
  assert.equal(ids.length, mock.mail.length - 2);
});

test("errors: 401 auth, 403 rateLimitExceeded is a rate limit (not permission), 403 scope -> permission, 429 retry-after", async () => {
  const mock = createMock();
  const bad = createGoogleClient({ kind: "oauth2", accessToken: "ya29.WRONG-secret-token" }, mock.handle, { baseUrl: mock.baseUrl });
  const e1 = await caught(bad.fetchPage({ kind: "contact", cursor: null, since: null, pageSize: 5 }));
  assert.equal(e1.code, "auth");
  const good = createGoogleClient({ kind: "oauth2", accessToken: mock.accessToken }, mock.handle, { baseUrl: mock.baseUrl });
  mock.failNextWith(403, "userRateLimitExceeded");
  const e2 = await caught(good.fetchPage({ kind: "event", cursor: null, since: null, pageSize: 5 }));
  assert.equal(e2.code, "rate_limited");
  assert.equal(e2.retryAfterSeconds, 30);
  mock.failNext(403);
  assert.equal((await caught(good.testConnection())).code, "rate_limited");
  mock.failNextWith(403, "insufficientPermissions");
  assert.equal((await caught(good.fetchPage({ kind: "message", cursor: null, since: null, pageSize: 5 }))).code, "permission");
  mock.failNext(429, 1, 12);
  const e5 = await caught(good.fetchPage({ kind: "message", cursor: null, since: null, pageSize: 5 }));
  assert.equal(e5.code, "rate_limited");
  assert.equal(e5.retryAfterSeconds, 12);
  mock.failNext(503);
  assert.equal((await caught(good.testConnection())).code, "unavailable");
  assert.equal((await caught(good.fetchPage({ kind: "message", cursor: "not-a-cursor!!", since: null, pageSize: 5 }))).code, "invalid");
  for (const e of [e1, e2, e5]) {
    const t = `${e.message} ${JSON.stringify(e)} ${String(e.stack)}`;
    for (const s of ["ya29", "WRONG-secret", mock.accessToken, "invalid authentication credentials"]) assert.ok(!t.includes(s), `leaked ${s}`);
  }
});

test("parseAddresses handles display names with commas and bare addresses", () => {
  assert.deepEqual(parseAddresses(`"Doe, Jane" <Jane@Example.test>, bob@example.test, Carl <carl@example.test>`), ["jane@example.test", "bob@example.test", "carl@example.test"]);
  assert.deepEqual(parseAddresses(null), []);
  assert.deepEqual(parseAddresses("undisclosed-recipients:;"), []);
});
