import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ProviderError, type NeutralKind, type NeutralRecord, type ProviderClient } from "../../types.ts";
import { createTwilioClient } from "../client.ts";
import { createMock } from "../mock.ts";
import { computeTwilioSignature, verifyTwilioSignature } from "../webhook.ts";

async function drain(client: ProviderClient, kind: NeutralKind, since: string | null, pageSize = 2) {
  const records: NeutralRecord[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await client.fetchPage({ kind, cursor, since, pageSize });
    records.push(...page.records);
    cursor = page.nextCursor;
    pages++;
    assert.ok(pages < 100);
  } while (cursor);
  return { records, pages };
}

function setup() {
  const mock = createMock();
  const client = createTwilioClient({ kind: "basic", username: mock.accountSid, password: mock.authToken }, mock.handle, { baseUrl: mock.baseUrl });
  return { mock, client };
}

async function caught(p: Promise<unknown>): Promise<ProviderError> {
  try { await p; } catch (e) { assert.ok(e instanceof ProviderError); return e; }
  assert.fail("expected an error");
}

test("testConnection reads the account friendly_name with Basic auth", async () => {
  const { mock, client } = setup();
  { const t = await client.testConnection(); assert.deepEqual({ account: t.account, sandbox: t.sandbox }, { account: "Mock Dental Clinic", sandbox: false }); assert.ok(t.accountId, "provider account id"); }
  assert.equal(mock.calls[0]!.path, `/2010-04-01/Accounts/${mock.accountSid}.json`);
  assert.deepEqual(mock.seen[0], { scheme: "Basic", authOk: true, form: null });
});

test("message backfill over >=3 pages equals the seed, following next_page_uri", async () => {
  const { mock, client } = setup();
  const { records, pages } = await drain(client, "message", null, 2);
  assert.ok(pages >= 3, `pages=${pages}`);
  assert.deepEqual(records.map((r) => r.externalId).sort(), mock.messages.map((m) => String(m.sid)).sort());
  assert.equal(mock.calls[0]!.query.PageSize, "2");
  assert.ok(mock.calls[1]!.query.PageToken?.startsWith("PA"));
  assert.equal(mock.calls[1]!.query.Page, "1");
  const seed = mock.messages[1]!;
  const r = records.find((x) => x.externalId === seed.sid)!;
  assert.deepEqual(r.fields, {
    channel: "sms", from: seed.from as string, to: [String(seed.to)], snippet: "Synthetic message 1", body: "Synthetic message 1",
    sent_at: new Date(Date.parse(String(seed.date_sent))).toISOString(),
    thread_external_id: `sms:${[String(seed.from), String(seed.to)].sort().join("|")}`, direction: "inbound", status: "received",
  });
  assert.match(String(r.updatedAt), /Z$/);
  const long = records.find((x) => String(x.fields.body).length === 250)!;
  assert.equal(String(long.fields.snippet).length, 200);
  assert.equal(records.filter((x) => x.fields.direction === "outbound").length, 5);
});

test("call backfill maps duration, direction and times", async () => {
  const { mock, client } = setup();
  const { records, pages } = await drain(client, "call", null, 2);
  assert.ok(pages >= 3);
  assert.equal(records.length, mock.calls_.length);
  const c = records.find((x) => x.externalId === mock.calls_[3]!.sid)!;
  assert.equal(c.fields.duration_seconds, 183);
  assert.equal(c.fields.direction, "inbound");
  assert.equal(c.fields.status, "completed");
  assert.equal(c.fields.started_at, new Date(Date.parse(String(mock.calls_[3]!.start_time))).toISOString());
});

test("incremental sends DateSent>= (day) and returns only changed messages", async () => {
  const { mock, client } = setup();
  const since = new Date(Date.now() - 1000).toISOString();
  const recent = mock.messages[6]!; // sent ~54 days ago: status change visible only if updated after since
  mock.updateMessage(String(recent.sid), { status: "failed" }, new Date(Date.now() + 5000));
  const fresh = mock.addMessage({ date_sent: new Date(Date.now() + 1000), body: "New one" });
  const { records } = await drain(client, "message", since, 2);
  assert.deepEqual(records.map((r) => r.externalId), [String(fresh.sid)], "status change on an old message is not visible through DateSent (documented)");
  assert.equal(mock.calls[0]!.query["DateSent>"], since.slice(0, 10));
  // same-day but earlier than since is dropped client-side
  const sameDayEarlier = mock.addMessage({ date_sent: new Date(Date.parse(since) - 1), body: "Before since" });
  const again = await drain(client, "message", since, 10);
  assert.ok(!again.records.some((r) => r.externalId === sameDayEarlier.sid));
});

test("errors: wrong token -> auth, 429 -> rate_limited with retryAfterSeconds, credentials never in messages", async () => {
  const mock = createMock();
  const bad = createTwilioClient({ kind: "basic", username: mock.accountSid, password: "wrong_token_secret_99" }, mock.handle, { baseUrl: mock.baseUrl });
  const e1 = await caught(bad.testConnection());
  assert.equal(e1.code, "auth");
  const good = createTwilioClient({ kind: "basic", username: mock.accountSid, password: mock.authToken }, mock.handle, { baseUrl: mock.baseUrl });
  mock.failNext(429, 1, 11);
  const e2 = await caught(good.fetchPage({ kind: "message", cursor: null, since: null, pageSize: 5 }));
  assert.equal(e2.code, "rate_limited");
  assert.equal(e2.retryAfterSeconds, 11);
  mock.failNext(503);
  assert.equal((await caught(good.testConnection())).code, "unavailable");
  const e4 = await caught(good.fetchPage({ kind: "message", cursor: "https://evil.example/steal", since: null, pageSize: 5 }));
  assert.equal(e4.code, "invalid");
  for (const e of [e1, e2, e4]) {
    const t = `${e.message} ${JSON.stringify(e)} ${String(e.stack)}`;
    for (const s of ["wrong_token_secret_99", mock.authToken, btoa(`${mock.accountSid}:${mock.authToken}`), "Authenticate"]) assert.ok(!t.includes(s), `leaked ${s}`);
  }
  assert.equal((await caught(good.fetchPage({ kind: "invoice", cursor: null, since: null, pageSize: 5 }))).code, "invalid");
});

test("writer sends an SMS as form-encoded To/From/Body; bad numbers give a plain error", async () => {
  const { mock, client } = setup();
  const out = await client.push({ kind: "message", fields: { to: ["+15555550123"], from: "+15555550199", body: "Your appointment is tomorrow" } }, "idem-1");
  assert.match(out.externalId, /^SM[0-9a-f]{32}$/);
  const post = mock.seen.find((s) => s.form !== null)!;
  assert.deepEqual(post.form, { To: "+15555550123", From: "+15555550199", Body: "Your appointment is tomorrow" });
  assert.equal(mock.calls.at(-1)!.path, `/2010-04-01/Accounts/${mock.accountSid}/Messages.json`);
  await client.push({ kind: "message", fields: { to: ["+15555550124"], from: "MG" + "0".repeat(32), body: "Via service" } }, "idem-2");
  assert.ok(mock.seen.at(-1)!.form!.MessagingServiceSid);
  const e = await caught(client.push({ kind: "message", fields: { to: ["12"], from: "+15555550199", body: "x" } }, "idem-3"));
  assert.equal(e.code, "invalid");
  assert.ok(!e.message.includes("12"));
});

// ---- X-Twilio-Signature (expected value computed here from the documented algorithm) ----------------------
const TOKEN = "12345abcdef_synthetic_token";
function expected(url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return createHmac("sha1", TOKEN).update(data).digest("base64");
}

test("verifyTwilioSignature accepts the documented signature and the port variant", () => {
  const url = "https://mycompany.example/myapp.php?foo=1&bar=2";
  const params = { CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234", From: "+12349013030", To: "+18005551212" };
  const sig = expected(url, params);
  assert.equal(computeTwilioSignature(TOKEN, url, params), sig);
  assert.equal(verifyTwilioSignature(TOKEN, url, params, sig), true);
  assert.equal(verifyTwilioSignature(TOKEN, "https://mycompany.example:443/myapp.php?foo=1&bar=2", params, sig), true);
  assert.equal(verifyTwilioSignature(TOKEN, url, params, expected("https://mycompany.example:443/myapp.php?foo=1&bar=2", params)), true);
  assert.equal(verifyTwilioSignature(TOKEN, "https://h.example/x", {}, expected("https://h.example/x", {})), true);
});

test("verifyTwilioSignature rejects tampered params, url, token and missing header", () => {
  const url = "https://mycompany.example/sms";
  const params = { Body: "hi", From: "+15555550100", MessageSid: "SM1" };
  const sig = expected(url, params);
  assert.equal(verifyTwilioSignature(TOKEN, url, { ...params, Body: "hj" }, sig), false);
  assert.equal(verifyTwilioSignature(TOKEN, url, { ...params, Extra: "1" }, sig), false);
  assert.equal(verifyTwilioSignature(TOKEN, url + "?x=1", params, sig), false);
  assert.equal(verifyTwilioSignature("other_token", url, params, sig), false);
  assert.equal(verifyTwilioSignature(TOKEN, url, params, null), false);
  assert.equal(verifyTwilioSignature(TOKEN, url, params, sig.slice(0, -2)), false);
});
