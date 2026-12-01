/**
 * End-to-end over the six T1 provider mocks, through the vault path: connector auth (placeholders) -> vaultHttp ->
 * a fake of core's ctx.connections.fetch (substitutes secrets in header values only) -> spec-based mock ->
 * provider client -> runner/engine -> fake module upsert (three-way merge) -> links. Then: idempotent re-run,
 * a One-side edit producing a review item, 429 backoff + resume, 401 -> needs attention.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { RecordRef, RecordUpsertInput, RecordUpsertResult, RecordFieldValue } from "@one/contract";
import { CONNECTORS, vaultHttp } from "../../connectors.ts";
import { runToIdle, memoryStore } from "../runner.ts";
import { newStream, mergeFields, type StreamState } from "../engine.ts";
import type { MockServer, NeutralKind } from "../../providers/types.ts";
import { createMock as stripeMock } from "../../providers/stripe/mock.ts";
import { createMock as twilioMock } from "../../providers/twilio/mock.ts";
import { createMock as googleMock } from "../../providers/google/mock.ts";
import { createMock as qboMock, QBO_MOCK_TOKEN, QBO_MOCK_REALM } from "../../providers/quickbooks/mock.ts";
import { createMock as xeroMock, XERO_MOCK_TOKEN, XERO_MOCK_TENANT } from "../../providers/xero/mock.ts";
import { createMock as waveMock, WAVE_MOCK_TOKEN, WAVE_MOCK_BUSINESS } from "../../providers/wave/mock.ts";

/** Fake of core's Connections.fetch: placeholders only in header values; secrets never leave this function. */
function fakeVault(secret: Record<string, string>, handle: MockServer["handle"], seen: { headersHadPlaceholder: boolean }) {
  return async (req: Request) => {
    if (/\{\{/.test(decodeURIComponent(req.url))) throw new Error("placeholder in URL rejected");
    const headers = new Headers();
    req.headers.forEach((v, k) => {
      if (v.includes("{{")) seen.headersHadPlaceholder = true;
      headers.set(k, v.replace(/\{\{basic\(([a-z0-9_]+),([a-z0-9_]+)\)\}\}/g, (_, a: string, b: string) => btoa(`${secret[a]}:${secret[b]}`)).replace(/\{\{secret\.([a-z0-9_]+)\}\}/g, (_, k2: string) => secret[k2] ?? ""));
    });
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.text();
    if (body && body.includes("{{")) throw new Error("placeholder in body rejected");
    return handle(new Request(req.url, { method: req.method, headers, body }));
  };
}

/** Fake module: stores records, applies the three-way rule, reports conflicts. */
function fakeModule() {
  const rows = new Map<string, Record<string, RecordFieldValue>>();
  let n = 0;
  const calls: RecordUpsertInput[] = [];
  const upsert = async (ref: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult> => {
    calls.push(input);
    return {
      results: input.rows.map((r) => {
        const id = r.id ?? `${ref}:${++n}`;
        const cur = rows.get(id);
        if (!cur) { rows.set(id, { ...r.fields }); return { key: r.key, status: "created" as const, id }; }
        const m = mergeFields(r.previous, cur, r.fields, input.conflictPolicy ?? "keep_one");
        Object.assign(cur, m.patch);
        return { key: r.key, status: m.conflicts.length && !Object.keys(m.patch).length ? "conflict" as const : "updated" as const, id, ...(m.conflicts.length ? { conflicts: m.conflicts } : {}) };
      }),
    };
  };
  return { rows, upsert, calls };
}

/** Identity mapping onto every neutral field (production uses the record type's field keys). */
const ALL = new (class extends Set<string> { override has() { return true; } })();

interface Case { provider: keyof typeof CONNECTORS; mock: () => MockServer; secret: (m: MockServer) => Record<string, string>; meta: (m: MockServer) => Record<string, string | number | boolean | null>; kinds?: NeutralKind[] }
const CASES: Case[] = [
  { provider: "stripe", mock: () => stripeMock(), secret: (m) => ({ api_key: (m as unknown as { secretKey: string }).secretKey }), meta: () => ({ sandbox: true }) },
  { provider: "twilio", mock: () => twilioMock(), secret: (m) => { const t = m as unknown as { accountSid: string; authToken: string }; return { account_sid: t.accountSid, auth_token: t.authToken }; }, meta: (m) => ({ account_sid: (m as unknown as { accountSid: string }).accountSid }) },
  { provider: "google", mock: () => googleMock(), secret: (m) => ({ access_token: (m as unknown as { accessToken: string }).accessToken }), meta: () => ({}) },
  { provider: "quickbooks", mock: () => qboMock(), secret: () => ({ access_token: QBO_MOCK_TOKEN }), meta: () => ({ realmId: QBO_MOCK_REALM, sandbox: true }) },
  { provider: "xero", mock: () => xeroMock(), secret: () => ({ access_token: XERO_MOCK_TOKEN }), meta: () => ({ tenantId: XERO_MOCK_TENANT }) },
  { provider: "wave", mock: () => waveMock(), secret: () => ({ access_token: WAVE_MOCK_TOKEN }), meta: () => ({ businessId: WAVE_MOCK_BUSINESS }) },
];

for (const c of CASES) {
  test(`${c.provider}: backfill every stream through the vault path, idempotent re-run, review item, 429 resume, 401 stop`, async () => {
    const def = CONNECTORS[c.provider]!;
    const mock = c.mock();
    const secret = c.secret(mock);
    const seen = { headersHadPlaceholder: false };
    const conn = { meta: c.meta(mock) };
    const client = def.factory(def.auth(conn), vaultHttp(fakeVault(secret, mock.handle, seen)), { baseUrl: mock.baseUrl });
    const account = await client.testConnection();
    assert.ok(account.account.length > 0, "account label");
    assert.ok(seen.headersHadPlaceholder, "credentials travelled as placeholders, substituted only in the vault");
    for (const s of def.streams) assert.ok(client.kinds.includes(s.kind), `${c.provider} client lists ${s.kind}`);

    const mod = fakeModule();
    const store = memoryStore();
    const states = new Map<NeutralKind, StreamState>();
    let total = 0;
    for (const s of def.streams) {
      const ref = (s.recordRef ?? `test.${s.kind}`) as RecordRef;
      const r = await runToIdle({ client, provider: c.provider, connectionId: "conn-1", kind: s.kind, recordRef: ref, state: newStream(), mapping: {}, destKeys: ALL, conflictPolicy: "keep_one", store, upsert: mod.upsert, pageSize: 2 });
      assert.equal(r.state.status, "idle", `${s.kind}: ${r.state.lastError?.message ?? ""}`);
      assert.ok(r.state.watermark, `${s.kind} watermark committed`);
      const linked = [...store.all.entries()].filter(([k]) => k.startsWith(`${s.kind}:`));
      assert.ok(linked.every(([, l]) => Object.keys(l.lastValues).length > 0), `${s.kind}: mapped fields reached the module`);
      assert.equal(r.state.counts.created, new Set([...store.all.keys()].filter((k) => k.startsWith(`${s.kind}:`))).size, `${s.kind} created = linked`);
      total += r.state.counts.created;
      states.set(s.kind, r.state);
    }
    assert.ok(total >= def.streams.length, `${c.provider} imported ${total} records`);
    const secretValues = Object.values(secret);
    const stored = JSON.stringify([...store.all.values(), mod.calls]);
    for (const v of secretValues) assert.ok(!stored.includes(v), "no secret in stored links or module calls");

    // Re-run as backfill again (no watermark): every record is unchanged, the module is not called.
    const before = mod.calls.length;
    for (const s of def.streams) {
      const ref = (s.recordRef ?? `test.${s.kind}`) as RecordRef;
      const r = await runToIdle({ client, provider: c.provider, connectionId: "conn-1", kind: s.kind, recordRef: ref, state: newStream(), mapping: {}, destKeys: ALL, conflictPolicy: "keep_one", store, upsert: mod.upsert, pageSize: 50 });
      assert.equal(r.state.counts.created + r.state.counts.updated, 0, `${s.kind} idempotent`);
    }
    assert.equal(mod.calls.length, before, "unchanged pages never reach the module");

    // A One-side edit + a source-side change on the same field -> review item, other fields still flow.
    const first = def.streams[0]!;
    const [extKey, link] = [...store.all.entries()].find(([k]) => k.startsWith(`${first.kind}:`))!;
    const field = Object.keys(link.lastValues).find((k) => typeof link.lastValues[k] === "string" && k !== "currency");
    assert.ok(field, `${c.provider}: a string field exists for the conflict check`);
    if (field) {
      mod.rows.get(link.recordId)![field] = "Edited in One";
      store.all.set(extKey, { ...link, lastValues: { ...link.lastValues, [field]: "older source value" }, valuesHash: "stale" });
      const ref = (first.recordRef ?? `test.${first.kind}`) as RecordRef;
      await runToIdle({ client, provider: c.provider, connectionId: "conn-1", kind: first.kind, recordRef: ref, state: newStream(), mapping: {}, destKeys: ALL, conflictPolicy: "keep_one", store, upsert: mod.upsert, pageSize: 50 });
      assert.ok(store.conflicts.some((x) => x.field === field && x.one === "Edited in One"), `${c.provider} conflict queued for ${field}`);
      assert.equal(mod.rows.get(link.recordId)![field], "Edited in One", "One's edit kept by default");
    }

    // 429 mid-run: stream backs off with the cursor kept, then resumes to idle.
    const s0 = def.streams[0]!;
    mock.failNext(429, 1, 7);
    const ref0 = (s0.recordRef ?? `test.${s0.kind}`) as RecordRef;
    const rl = await runToIdle({ client, provider: c.provider, connectionId: "conn-1", kind: s0.kind, recordRef: ref0, state: newStream(), mapping: {}, destKeys: ALL, conflictPolicy: "keep_one", store, upsert: mod.upsert, pageSize: 2 });
    assert.equal(rl.state.status, "backoff");
    assert.equal(rl.state.lastError?.code, "rate_limited");
    const resumed = await runToIdle({ client, provider: c.provider, connectionId: "conn-1", kind: s0.kind, recordRef: ref0, state: rl.state, mapping: {}, destKeys: ALL, conflictPolicy: "keep_one", store, upsert: mod.upsert, pageSize: 2, now: () => new Date(Date.now() + 3600_000) });
    assert.equal(resumed.state.status, "idle");

    // 401: revoked access stops the stream at once with a plain message and no secret in it.
    mock.failNext(401, 1);
    const dead = await runToIdle({ client, provider: c.provider, connectionId: "conn-1", kind: s0.kind, recordRef: ref0, state: newStream(), mapping: {}, destKeys: ALL, conflictPolicy: "keep_one", store, upsert: mod.upsert });
    assert.equal(dead.state.status, "needs_attention");
    assert.match(dead.state.lastError?.message ?? "", /Reconnect|sign-in|accept/i);
    for (const v of secretValues) assert.ok(!(dead.state.lastError?.message ?? "").includes(v));
  });
}

test("vaultHttp rewrites placeholder Basic auth into core's basic() form and leaves other headers alone", async () => {
  let got = "";
  const http = vaultHttp(async (r) => { got = r.headers.get("authorization") ?? ""; return new Response("{}"); });
  await http(new Request("https://api.twilio.com/x", { headers: { authorization: `Basic ${btoa("AC0123:{{secret.auth_token}}")}` } }));
  assert.equal(got, "Basic {{basic(account_sid,auth_token)}}");
  await http(new Request("https://api.twilio.com/x", { headers: { authorization: `Basic ${btoa("{{secret.user}}:{{secret.pass}}")}` } }));
  assert.equal(got, "Basic {{basic(user,pass)}}");
  await http(new Request("https://api.stripe.com/x", { headers: { authorization: "Bearer {{secret.api_key}}" } }));
  assert.equal(got, "Bearer {{secret.api_key}}");
});
